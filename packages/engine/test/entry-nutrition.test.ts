import assert from "node:assert/strict";
import { rejection } from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import { twoUsers } from "./support/two-users.ts";

const post = (body: object) => ({ method: "POST", body: JSON.stringify(body) });
const askPath = "/api/questions/entry-nutrition";
const answerPath = "/api/questions/answer";
const label = {
  kcal: 200,
  protein_g: 12,
  carbs_g: 20,
  fat_g: 5,
  source: "Label",
};

test("entry questions refuse foreign and complete entries and fill missing kcal", async (context) => {
  const { admin, member } = await twoUsers(context, "fallback");
  const logged = await admin.request(
    "/api/intake",
    post({ client_id: "example", name: "Example stew", protein_g: 9 }),
  );
  assert.equal(logged.status, 201);
  const { entry } = await logged.json();
  const request = post({ entry_id: entry.id });
  await rejection(await member.request(askPath, request), 404, "not_found");
  const question = await admin.request(askPath, request);
  assert.equal(question.status, 201);
  const { id } = await question.json();
  const answer = await admin.request(answerPath, post({ id, answer: label }));
  assert.equal(answer.status, 200);
  await rejection(
    await admin.request(askPath, request),
    409,
    "nutrition_complete",
  );
  const read = await admin.request(`/api/intake/${entry.id}`, {
    method: "PATCH",
    body: JSON.stringify({ portion_note: "Example serving" }),
  });
  assert.equal(read.status, 200);
  const { kcal, protein_g, carbs_g, fat_g } = (await read.json()).entry;
  assert.deepEqual(
    { kcal, protein_g, carbs_g, fat_g },
    { kcal: 200, protein_g: 9, carbs_g: 20, fat_g: 5 },
  );
});

test("a whole-meal answer needs logged kcal and cannot update a replacement entry", async (context) => {
  const { admin } = await twoUsers(context, "fallback");
  const log = async (client_id: string) =>
    (
      await (
        await admin.request(
          "/api/intake",
          post({ client_id, name: "Example stew", kcal: 100, protein_g: 6 }),
        )
      ).json()
    ).entry.id;
  const entryId = await log("original");
  const { id } = await (
    await admin.request(askPath, post({ entry_id: entryId }))
  ).json();
  const entryPath = `/api/intake/${entryId}`;
  const edited = await admin.request(entryPath, {
    method: "PATCH",
    body: JSON.stringify({ kcal: null }),
  });
  assert.equal(edited.status, 200);
  const answer = post({ id, answer: label });
  await rejection(
    await admin.request(answerPath, answer),
    409,
    "entry_calories_changed",
  );
  assert.equal(
    (await admin.request(entryPath, { method: "DELETE" })).status,
    200,
  );
  assert.equal(await log("replacement"), entryId);
  await rejection(await admin.request(answerPath, answer), 404, "not_found");
});
